/**
 * The MCP door's bounds, driven through the REAL middleware chain (src/app.ts `handler`):
 *
 *   RCX-117 — a GET/DELETE on MCP_PATH is refused (405) before any server is built; it used
 *             to open a never-ending `text/event-stream` that withCompression awaited forever,
 *             with a keep-alive interval rooting a fresh McpServer for the life of the process.
 *             The per-request server is closed on cancel/abort, not only on flush.
 *   RCX-116 — a JSON-RPC batch is charged like /batch: ≤ MAX_BATCH_QUERIES messages, one
 *             rate-limit token per message; its tool calls run one at a time, inside the
 *             request deadline, and no statement is sent past it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { handler } from '../src/app';
import { config, dbNames } from '../src/config';
import { MAX_BATCH_QUERIES } from '../src/constants';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { closeWhenDone } from '../src/mcp/server';
import { withCompression } from '../src/middleware/compress';
import { checkRateLimit } from '../src/security/rate-limiter';
import { invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0];
const MCP_URL = `http://localhost${config.BASE_PATH}${config.MCP_PATH}`;
let ipSeq = 0;
// TEST-NET-1, used by no other gate: the limiter's buckets are process state shared by every file.
const freshIp = () => `192.0.2.${++ipSeq}`;

/** Resolve the promise, or null if it is still pending after `ms` (a hang is a red, not a stall). */
async function within<T>(promise: Promise<T>, ms = 1000): Promise<T | null> {
	return Promise.race([promise, Bun.sleep(ms).then(() => null)]);
}

function mcpPost(body: unknown, ip: string = freshIp()): Request {
	return new Request(MCP_URL, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
			'x-forwarded-for': ip,
		},
		body: JSON.stringify(body),
	});
}

const toolCall = (
	id: number,
	name = 'count_records',
	args: Record<string, unknown> = { db: DB, table: 'probe' },
) => ({
	jsonrpc: '2.0',
	id,
	method: 'tools/call',
	params: { name, arguments: args },
});

// A seam that records concurrency and the statement bound each statement was sent with.
let inFlight = 0;
let maxInFlight = 0;
let statementDelayMs = 0;
const limits: Array<number | null> = [];
const statements: string[] = [];

async function seam(
	_db: string,
	sql: string,
	_params: unknown[],
	limitMs: number | null,
): Promise<DbRow[]> {
	statements.push(sql);
	limits.push(limitMs);
	inFlight++;
	maxInFlight = Math.max(maxInFlight, inFlight);
	try {
		if (statementDelayMs > 0) await Bun.sleep(statementDelayMs);
		if (sql.includes('INFORMATION_SCHEMA.COLUMNS'))
			return [{ COLUMN_NAME: 'section_id', DATA_TYPE: 'int' }];
		return [{ total: 1 }];
	} finally {
		inFlight--;
	}
}

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => __setTestDbExecute(null));
afterEach(() => {
	inFlight = 0;
	maxInFlight = 0;
	statementDelayMs = 0;
	limits.length = 0;
	statements.length = 0;
	invalidateSchemaCache();
});

describe('RCX-117 — only POST reaches the MCP transport', () => {
	test.each(['GET', 'DELETE'])(
		'%s on MCP_PATH answers 405 (Allow: POST), promptly, through the whole chain',
		async (method) => {
			const res = await within(
				handler(
					new Request(MCP_URL, {
						method,
						headers: { accept: 'text/event-stream', 'x-forwarded-for': freshIp() },
					}),
				),
			);
			expect(res).not.toBeNull();
			expect(res?.status).toBe(405);
			expect(res?.headers.get('allow')).toBe('POST');
		},
	);

	test('withCompression passes a never-ending text/event-stream through without buffering it', async () => {
		// "Endless" for the length of the gate: it yields to the timers between chunks (as a real
		// keep-alive does) and only ends after ~3 s, so a buffering layer shows as a red, not a hang.
		let chunks = 0;
		const endless = new ReadableStream<Uint8Array>({
			async pull(controller) {
				await Bun.sleep(1);
				if (++chunks > 3000) return controller.close();
				controller.enqueue(new TextEncoder().encode(': keep-alive\n\n'));
			},
		});
		const compress = withCompression(
			async () => new Response(endless, { headers: { 'content-type': 'text/event-stream' } }),
		);
		const res = await within(
			compress(new Request(MCP_URL, { headers: { 'accept-encoding': 'gzip' } })),
		);
		expect(res).not.toBeNull();
		expect(res?.headers.get('content-encoding')).toBeNull();
		await res?.body?.cancel();
	});

	test('a POST still streams its whole answer through the chain', async () => {
		const res = await within(handler(mcpPost(toolCall(1, 'list_databases', {}))));
		expect(res?.status).toBe(200);
		expect(await res?.text()).toContain('databases');
	});
});

describe('RCX-117 — the per-request server is closed exactly once, however the stream ends', () => {
	const closable = () => {
		const server = {
			closes: 0,
			async close() {
				server.closes++;
			},
		};
		return server;
	};
	const finite = () => new Response('data: x\n\n').body as ReadableStream<Uint8Array>;
	const endless = () =>
		new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(new Uint8Array([58])) });

	test('on the stream ending', async () => {
		const server = closable();
		await new Response(closeWhenDone(finite(), server, new AbortController().signal)).text();
		expect(server.closes).toBe(1);
	});

	test('on the reader cancelling', async () => {
		const server = closable();
		const stream = closeWhenDone(endless(), server, new AbortController().signal);
		await stream.cancel();
		expect(server.closes).toBe(1);
	});

	test('on the client aborting the request', async () => {
		const server = closable();
		const abort = new AbortController();
		closeWhenDone(endless(), server, abort.signal);
		abort.abort();
		abort.abort();
		expect(server.closes).toBe(1);
	});
});

describe('RCX-116 — a JSON-RPC batch is charged and bounded like /batch', () => {
	test(`more than ${MAX_BATCH_QUERIES} messages is refused (400) before any call runs`, async () => {
		const batch = Array.from({ length: MAX_BATCH_QUERIES + 1 }, (_, i) => toolCall(i + 1));
		const res = await handler(mcpPost(batch));
		expect(res.status).toBe(400);
		expect(statements.length).toBe(0);
	});

	test('a body still arriving at the deadline is a 504', async () => {
		const original = config.REQUEST_TIMEOUT_MS;
		config.REQUEST_TIMEOUT_MS = 100;
		const neverEnds = new ReadableStream<Uint8Array>({
			start: (controller) => controller.enqueue(new TextEncoder().encode('{"jsonrpc":')),
		});
		try {
			const req = new Request(MCP_URL, {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-forwarded-for': freshIp() },
				body: neverEnds,
				duplex: 'half',
			} as RequestInit);
			expect((await within(handler(req)))?.status).toBe(504);
		} finally {
			config.REQUEST_TIMEOUT_MS = original;
		}
	});

	test('every failed call says so with isError and the one documented message; a result does not (RDA-822)', async () => {
		const answer = async (name: string, args: Record<string, unknown>) => {
			const text = await (await handler(mcpPost(toolCall(1, name, args)))).text();
			const data = text.split('\n').find((line) => line.startsWith('data: ')) as string;
			return (
				JSON.parse(data.slice(6)) as { result: { isError?: boolean; content: { text: string }[] } }
			).result;
		};
		const failures: [string, Record<string, unknown>, string][] = [
			[
				'search_records',
				{ db: DB, table: 'probe', limit: 5000 },
				'Error: Invalid arguments for search_records — limit: ',
			],
			['search_records', { db: DB }, 'Error: Invalid arguments for search_records — table: '],
			['search_records', { db: 'zz_not_published', table: 'probe' }, 'Error: '],
			['no_such_tool', {}, 'Error: Unknown tool: no_such_tool'],
		];
		for (const [name, args, message] of failures) {
			const result = await answer(name, args);
			expect({ message, isError: result.isError }).toEqual({ message, isError: true });
			expect(result.content[0]?.text).toStartWith(message);
		}
		const served = await answer('list_databases', {});
		expect(served).not.toHaveProperty('isError');
		expect(JSON.parse(served.content[0]?.text as string)).toHaveProperty('databases');
	});

	test('N messages cost N rate-limit tokens', async () => {
		const ip = freshIp();
		// Leave exactly 10 tokens: a 10-message batch is 1 (routeRequest) + 9 (charged here).
		for (let i = 0; i < config.RATE_LIMIT_RPM - 10; i++) {
			checkRateLimit(new Request('http://localhost/x', { headers: { 'x-forwarded-for': ip } }));
		}
		const batch = Array.from({ length: 10 }, (_, i) => toolCall(i + 1, 'list_databases', {}));
		const first = await handler(mcpPost(batch, ip));
		expect(first.status).toBe(200);
		await first.text();
		// The bucket is empty now: one more single-message POST is refused.
		const second = await handler(mcpPost(toolCall(99, 'list_databases', {}), ip));
		expect(second.status).toBe(429);
	});

	test('the tool calls of one POST run one at a time', async () => {
		statementDelayMs = 15;
		const batch = Array.from({ length: 5 }, (_, i) =>
			toolCall(i + 1, 'count_records', { db: DB, table: `probe${i}` }),
		);
		const res = await handler(mcpPost(batch));
		const text = await res.text();
		expect(text).toContain('"id":5');
		expect(statements.length).toBeGreaterThanOrEqual(5);
		expect(maxInFlight).toBe(1);
	});

	test('every statement runs inside the request deadline, and none is sent past it', async () => {
		const original = {
			request: config.REQUEST_TIMEOUT_MS,
			statement: config.DB_STATEMENT_TIMEOUT_MS,
		};
		// Scaled for a loaded runner (the full concurrent pre-push gate): a 60 ms budget was
		// spent by setup alone there, so not even the first statement was sent. The arithmetic
		// is unchanged — 8 statements × 400 ms can never fit in 600 ms — with headroom for load.
		config.REQUEST_TIMEOUT_MS = 600;
		config.DB_STATEMENT_TIMEOUT_MS = 0;
		statementDelayMs = 400;
		try {
			const batch = Array.from({ length: 4 }, (_, i) =>
				toolCall(i + 1, 'count_records', { db: DB, table: `late${i}` }),
			);
			const res = await handler(mcpPost(batch));
			const text = await res.text();
			// Every statement that WAS sent carried the request's remaining time as its limit.
			expect(limits.length).toBeGreaterThan(0);
			for (const limit of limits) {
				expect(limit).not.toBeNull();
				expect(limit as number).toBeLessThanOrEqual(600);
			}
			// 4 calls × 2 statements × 400 ms cannot fit in 600 ms: the late ones were refused, unsent.
			expect(statements.length).toBeLessThan(8);
			expect(text).toContain('took too long');
		} finally {
			config.REQUEST_TIMEOUT_MS = original.request;
			config.DB_STATEMENT_TIMEOUT_MS = original.statement;
		}
	});
});
