/**
 * RCD-26 — every statement carries a DATABASE-enforced time limit, and an abandoned request
 * stops spending the database.
 *
 * Before: dbExecute sent the statement bare. REQUEST_TIMEOUT_MS answered 504 but could not
 * cancel the handler, which kept its pooled connection and kept issuing statements; the MCP
 * path, exempt from the race, had no bound at all. This file gates the DB-less half (what
 * limit each statement is sent with, the deadline refusal, the errno mapping); the REAL
 * driver half — MariaDB killing the statement and the connection coming back — is
 * test/unit/publication_api_v2_statement_timeout_native.test.ts, against the suite server.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { config, dbNames } from '../src/config';
import {
	__setTestDbExecute,
	boundStatementSql,
	dbExecute,
	mapStatementError,
	statementBoundMs,
} from '../src/db/pool';
import { TimeoutError } from '../src/errors';
import { raceWithTimeout } from '../src/middleware/timeout';

const DB = dbNames[0];
const original = {
	request: config.REQUEST_TIMEOUT_MS,
	statement: config.DB_STATEMENT_TIMEOUT_MS,
	mcp: config.MCP_ENABLED,
};

afterEach(() => {
	__setTestDbExecute(null);
	config.REQUEST_TIMEOUT_MS = original.request;
	config.DB_STATEMENT_TIMEOUT_MS = original.statement;
	config.MCP_ENABLED = original.mcp;
});

/** Record the limit every statement would have been sent with. */
function recordLimits(): Array<number | null> {
	const limits: Array<number | null> = [];
	__setTestDbExecute(async (_db, _sql, _params, limitMs) => {
		limits.push(limitMs);
		return [{ ok: 1 }];
	});
	return limits;
}

describe('statementBoundMs — the smaller of the per-statement limit and the request remainder', () => {
	test('no request deadline: the per-statement limit', () => {
		expect(statementBoundMs(null, 10000)).toBe(10000);
	});
	test('both disabled: no limit at all', () => {
		expect(statementBoundMs(null, 0)).toBeNull();
	});
	test('the request remainder wins when it is shorter', () => {
		expect(statementBoundMs(250, 10000)).toBe(250);
	});
	test('the per-statement limit wins when it is shorter', () => {
		expect(statementBoundMs(20000, 3000)).toBe(3000);
	});
	test('a passed deadline stays non-positive even with no per-statement limit', () => {
		expect(statementBoundMs(-5, 0)).toBe(-5);
	});
});

describe('boundStatementSql — the statement as MariaDB receives it', () => {
	test('a per-statement override in seconds, ms resolution', () => {
		expect(boundStatementSql('SELECT 1', 2500)).toBe(
			'SET STATEMENT max_statement_time=2.500 FOR SELECT 1',
		);
	});
	test('never below 1 ms — 0 would mean "no limit" to MariaDB', () => {
		expect(boundStatementSql('SELECT 1', 0.2)).toBe(
			'SET STATEMENT max_statement_time=0.001 FOR SELECT 1',
		);
	});
	test('a fractional remainder rounds UP, never to a longer-than-asked whole second', () => {
		expect(boundStatementSql('SELECT 1', 1234.2)).toBe(
			'SET STATEMENT max_statement_time=1.235 FOR SELECT 1',
		);
	});
	test('no limit: the statement verbatim', () => {
		expect(boundStatementSql('SELECT 1', null)).toBe('SELECT 1');
	});
});

describe('mapStatementError — errno 1969 is a 504, nothing else is', () => {
	test('ER_STATEMENT_TIMEOUT becomes a TimeoutError', () => {
		const mapped = mapStatementError(Object.assign(new Error('interrupted'), { errno: 1969 }));
		expect(mapped).toBeInstanceOf(TimeoutError);
		expect((mapped as TimeoutError).status).toBe(504);
	});
	test('any other driver error passes through untouched', () => {
		const other = Object.assign(new Error('syntax'), { errno: 1064 });
		expect(mapStatementError(other)).toBe(other);
		expect(mapStatementError(null)).toBeNull();
	});
});

describe('dbExecute — the limit each statement is sent with', () => {
	test('outside a request (a script, the MCP endpoint): DB_STATEMENT_TIMEOUT_MS', async () => {
		config.DB_STATEMENT_TIMEOUT_MS = 4321;
		const limits = recordLimits();
		await dbExecute(DB, 'SELECT 1', [], 'bounded');
		expect(limits).toEqual([4321]);
	});

	test('inside a request: what is left of REQUEST_TIMEOUT_MS, below the per-statement limit', async () => {
		config.REQUEST_TIMEOUT_MS = 1000;
		config.DB_STATEMENT_TIMEOUT_MS = 10000;
		const limits = recordLimits();
		await raceWithTimeout(new Request('http://localhost/x'), async () => {
			await dbExecute(DB, 'SELECT 1', [], 'bounded');
			await Bun.sleep(200);
			await dbExecute(DB, 'SELECT 2', [], 'bounded');
			return new Response('ok');
		});
		expect(limits).toHaveLength(2);
		const [first, second] = limits as number[];
		expect(first).toBeLessThanOrEqual(1000);
		expect(first).toBeGreaterThan(900);
		// The second statement gets only the remainder: the deadline is the request's, not one
		// fresh window per statement.
		expect(second).toBeLessThanOrEqual(first - 150);
	});

	test('after the 504, the abandoned handler sends NO further statement', async () => {
		config.REQUEST_TIMEOUT_MS = 50;
		const limits = recordLimits();
		let late: unknown = 'not reached';
		let finished!: () => void;
		const handlerDone = new Promise<void>((resolve) => {
			finished = resolve;
		});
		const response = raceWithTimeout(new Request('http://localhost/x'), async () => {
			await dbExecute(DB, 'SELECT 1', [], 'bounded');
			await Bun.sleep(120);
			try {
				await dbExecute(DB, 'SELECT 2', [], 'bounded');
				late = 'sent';
			} catch (error) {
				late = error;
			} finally {
				finished();
			}
			return new Response('late');
		});
		await expect(response).rejects.toThrow(TimeoutError);
		await handlerDone;
		expect(late).toBeInstanceOf(TimeoutError);
		expect(limits).toHaveLength(1);
	});

	test('the MCP path opens the request deadline scope so statements past it fail and within it are bounded (SEC7-178)', async () => {
		config.MCP_ENABLED = true;
		config.REQUEST_TIMEOUT_MS = 200;
		config.DB_STATEMENT_TIMEOUT_MS = 7000;
		const limits = recordLimits();
		const req = new Request(`http://localhost:3100${config.BASE_PATH}${config.MCP_PATH}`);
		await raceWithTimeout(req, async () => {
			await dbExecute(DB, 'SELECT 1', [], 'bounded');
			return new Response('stream');
		});
		expect(limits).toHaveLength(1);
		expect(limits[0]).toBeGreaterThan(0);
		expect(limits[0]).toBeLessThanOrEqual(200);

		config.REQUEST_TIMEOUT_MS = 20;
		await expect(
			raceWithTimeout(req, async () => {
				await Bun.sleep(40);
				await dbExecute(DB, 'SELECT 1', [], 'bounded');
				return new Response('stream');
			}),
		).rejects.toBeInstanceOf(TimeoutError);
	});

	test('both bounds disabled: the statement is sent without a limit', async () => {
		config.REQUEST_TIMEOUT_MS = 0;
		config.DB_STATEMENT_TIMEOUT_MS = 0;
		const limits = recordLimits();
		await raceWithTimeout(new Request('http://localhost/x'), async () => {
			await dbExecute(DB, 'SELECT 1', [], 'bounded');
			return new Response('ok');
		});
		expect(limits).toEqual([null]);
	});
});
