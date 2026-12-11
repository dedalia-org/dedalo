/**
 * REQUEST WEIGHT BUDGET (owner ruling E2; RCY-021; WC-2026-12-11-request-weight-budget).
 *
 * WHAT WENT WRONG. The parse door bounded the body's BYTES (8 MiB authenticated)
 * and then ran `rqoSchema.safeParse` on whatever those bytes held. The SQO
 * node/depth ceilings ran AFTER zod, and no wire array declared a maximum, so
 * one 8 MiB `{"sqo":{"filter":{"$and":[1,1,…4M]}}}` cost ~7 GB of RSS and ~6 s
 * of a blocked event loop before it was refused (RCY-021, measured).
 *
 * WHAT THIS GATE MEASURES — outcomes:
 *  1. The SHIPPED defaults are E2's (the catalog, not this machine).
 *  2. The structural walk refuses each bound, names it, and admits a body at
 *     the bound; the `options` per-key carve-out holds (an image attachment's
 *     bytes are its own budget's, never the 4 MiB text budget's).
 *  3. The walk's COST is the policy's, not the body's: a 4M-element body and a
 *     1M-element body are refused in the same (tiny) time.
 *  4. THE REAL DOOR (`handleRequest`): an 8 MiB authenticated body of 4M
 *     numbers under `$and`, `select` or `filter_by_locators` answers
 *     `request.budget_exceeded`, within a wall-time and RSS bound the old door
 *     broke by orders of magnitude. An ordinary authenticated read still runs.
 *  5. The work budget: charges accumulate per request, past the budget the
 *     typed refusal; two concurrent requests never share a budget or a memo;
 *     outside a request a charge is a no-op; a bad charge is an invariant.
 *
 * MUTATIONS (measured): drop `assertRequestStructure` from server.ts → leg 4
 * red on all three bodies (the `.max()`es alone do not bound a `z.unknown`
 * subtree: the `data` and `options` legs); drop `.max` on `$and` with the walk
 * in place → still green (the walk is the bound; the census in
 * rqo_scalar_bound_tripwire is what reds that).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { SERVER_KEYS as SERVER } from '../../src/config/catalog/server.ts';
import {
	assertRequestStructure,
	chargeRequestBudget,
	currentRequestBudget,
	memoizedInRequest,
	RequestBudget,
	type RequestStructureLimits,
	requestStructureLimits,
	runWithRequestBudget,
} from '../../src/core/api/request_budget.ts';
import { createSession, destroySession, SESSION_COOKIE } from '../../src/core/security/session_store.ts';

const CTX = { requestId: 'request-budget', startedAt: 0 };

const SMALL: RequestStructureLimits = {
	maxNodes: 50,
	maxDepth: 4,
	maxArray: 10,
	maxStringBytes: 100,
};

/** The refusal `fn` throws, as {code, bound} (or null when it does not throw). */
function refusalOf(fn: () => void): { code: string; bound: unknown } | null {
	try {
		fn();
		return null;
	} catch (error) {
		const typed = error as { code?: string; details?: { bound?: unknown } };
		return { code: String(typed.code), bound: typed.details?.bound };
	}
}

const tokens: string[] = [];
function liveCookie(): string {
	const token = createSession(-1, 'root', true);
	tokens.push(token);
	return `${SESSION_COOKIE}=${token}`;
}
afterAll(() => {
	for (const token of tokens) destroySession(token);
});

function post(body: string, cookie: string): Request {
	return new Request('http://localhost/api/v1/json', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', cookie },
		body,
	});
}

describe('request weight budget — E2', () => {
	test('1. the SHIPPED defaults are the ruling’s (catalog, not this machine)', () => {
		expect(SERVER.SERVER_REQUEST_MAX_NODES.default).toBe(10_000);
		expect(SERVER.SERVER_REQUEST_MAX_DEPTH.default).toBe(64);
		expect(SERVER.SERVER_REQUEST_MAX_ARRAY.default).toBe(2000);
		expect(SERVER.SERVER_REQUEST_MAX_STRING_BYTES.default).toBe(4 * 1024 * 1024);
		expect(SERVER.SERVER_REQUEST_WORK_UNITS.default).toBe(1_000_000);
	});

	test('2a. each structural bound refuses, typed and named; a body AT each bound passes', () => {
		const at = (fn: () => void) => refusalOf(fn);
		// array: 10 elements pass, 11 are refused
		expect(at(() => assertRequestStructure({ a: Array(10).fill(1) }, SMALL))).toBeNull();
		expect(at(() => assertRequestStructure({ a: Array(11).fill(1) }, SMALL))).toEqual({
			code: 'request.budget_exceeded',
			bound: 'array',
		});
		// an object is as wide as its members
		const wide: Record<string, number> = {};
		for (let index = 0; index < 11; index += 1) wide[`k${index}`] = index;
		expect(at(() => assertRequestStructure({ wide }, SMALL))?.bound).toBe('array');
		// depth: root = 1; 4 levels pass, 5 are refused
		expect(at(() => assertRequestStructure({ a: { b: { c: 1 } } }, SMALL))).toBeNull();
		expect(at(() => assertRequestStructure({ a: { b: { c: { d: 1 } } } }, SMALL))?.bound).toBe(
			'depth',
		);
		// nodes: five arrays of 10 under one object = 1 + 5 + 50 > 50
		const many = { a: Array(10).fill(1), b: Array(10).fill(1), c: Array(10).fill(1), d: Array(10).fill(1), e: Array(10).fill(1) };
		expect(at(() => assertRequestStructure(many, SMALL))?.bound).toBe('nodes');
		// string bytes: values AND keys, in UTF-8 (a 2-byte letter counts 2)
		expect(at(() => assertRequestStructure({ k: 'a'.repeat(99) }, SMALL))).toBeNull();
		expect(at(() => assertRequestStructure({ k: 'a'.repeat(100) }, SMALL))?.bound).toBe(
			'string_bytes',
		);
		expect(at(() => assertRequestStructure({ k: 'ñ'.repeat(50) }, SMALL))?.bound).toBe(
			'string_bytes',
		);
		expect(at(() => assertRequestStructure({ ['k'.repeat(101)]: 1 }, SMALL))?.bound).toBe(
			'string_bytes',
		);
	});

	test('2b. the options carve-out: a declared-budget key’s text is its own budget’s, nothing else is', () => {
		const image = 'A'.repeat(500);
		// options.image / options.images declare their own budget (OPTIONS_KEY_BUDGETS)
		expect(refusalOf(() => assertRequestStructure({ options: { image } }, SMALL))).toBeNull();
		const deeper = { ...SMALL, maxDepth: 5 };
		expect(
			refusalOf(() =>
				assertRequestStructure({ options: { images: [{ data_base64: image }] } }, deeper),
			),
		).toBeNull();
		// …an undeclared options key, a nested `options`, or `data` are charged
		expect(refusalOf(() => assertRequestStructure({ options: { other: image } }, SMALL))?.bound).toBe(
			'string_bytes',
		);
		expect(
			refusalOf(() => assertRequestStructure({ data: { options: { image } } }, SMALL))?.bound,
		).toBe('string_bytes');
		// …and the carve-out is for TEXT only: the declared key's width and depth still count
		expect(
			refusalOf(() => assertRequestStructure({ options: { images: Array(11).fill(1) } }, SMALL))
				?.bound,
		).toBe('array');
	});

	test('3. the walk costs the policy, not the body: 1M and 4M elements are refused alike, at once', () => {
		const limits = requestStructureLimits();
		const time = (size: number): number => {
			const body = { action: 'read', sqo: { section_tipo: 'x', filter: { $and: Array(size).fill(1) } } };
			const started = performance.now();
			expect(refusalOf(() => assertRequestStructure(body, limits))?.bound).toBe('array');
			return performance.now() - started;
		};
		time(10_000); // warm
		const small = time(1_000_000);
		const large = time(4_000_000);
		// O(limit): both are a single width check. Generous absolute ceiling (zod took ~6 s).
		expect(large).toBeLessThan(50);
		expect(small).toBeLessThan(50);
		// and a wide-but-flat body at the node bound is visited in O(nodes)
		const flat = { a: Array(limits.maxArray).fill(1) };
		const started = performance.now();
		assertRequestStructure(flat, limits);
		expect(performance.now() - started).toBeLessThan(50);
	});

	test('4. THE REAL DOOR: an 8 MiB body of 4M numbers is refused typed, in bounded time and memory', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const cookie = liveCookie();
		const four = `${'1,'.repeat(4_000_000 - 1)}1`;
		const bodies = {
			and: `{"action":"read","dd_api":"dd_core_api","sqo":{"section_tipo":"test3","filter":{"$and":[${four}]}}}`,
			select: `{"action":"read","dd_api":"dd_core_api","sqo":{"section_tipo":"test3","select":[${four}]}}`,
			pins: `{"action":"read","dd_api":"dd_core_api","sqo":{"section_tipo":"test3","filter_by_locators":[${four}]}}`,
			// z.unknown subtrees: no schema .max() can reach them — only the walk does
			data: `{"action":"save","dd_api":"dd_core_api","data":{"changed_data":[${four}]}}`,
			props: `{"action":"read","dd_api":"dd_core_api","source":{"properties":{"x":[${four}]}}}`,
		};
		for (const [name, body] of Object.entries(bodies)) {
			expect(body.length, name).toBeLessThan(8 * 1024 * 1024);
			Bun.gc(true);
			const rssBefore = process.memoryUsage().rss;
			const started = performance.now();
			const response = await handleRequest(post(body, cookie), CTX);
			const elapsed = performance.now() - started;
			const envelope = (await response.json()) as { error?: { code?: string; details?: { bound?: string } } };
			expect(envelope.error?.code, name).toBe('request.budget_exceeded');
			expect(envelope.error?.details?.bound, name).toBe('array');
			expect(response.status, name).toBe(400);
			// the old door: ~6 s and ~7 GB for `and`; the body read + JSON.parse is ~0.1 s / ~100 MB
			expect(elapsed, name).toBeLessThan(1500);
			expect(process.memoryUsage().rss - rssBefore, name).toBeLessThan(512 * 1024 * 1024);
		}
	});

	test('4b. an ordinary authenticated request still passes the door (control)', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const response = await handleRequest(
			post(JSON.stringify({ dd_api: 'dd_core_api', action: 'get_environment' }), liveCookie()),
			CTX,
		);
		expect(response.status).toBe(200);
	});

	test('5a. the work budget: charges accumulate per request; past it the typed refusal', () => {
		const budget = new RequestBudget(100);
		runWithRequestBudget(budget, () => {
			chargeRequestBudget(60, 'leg');
			chargeRequestBudget(40, 'leg');
			expect(budget.spent).toBe(100);
			expect(refusalOf(() => chargeRequestBudget(1, 'leg'))).toEqual({
				code: 'request.budget_exceeded',
				bound: 'work',
			});
		});
		// a bad charge is a programming error, never "free"
		expect(refusalOf(() => budget.charge(Number.NaN, 'leg'))?.code).toBe('internal.invariant');
		expect(refusalOf(() => budget.charge(-1, 'leg'))?.code).toBe('internal.invariant');
		// outside a request there is no caller to bound
		expect(currentRequestBudget()).toBeUndefined();
		expect(refusalOf(() => chargeRequestBudget(10 ** 12, 'outside'))).toBeNull();
	});

	test('5b. concurrent requests never share a budget or a memo', async () => {
		let computed = 0;
		const compute = async (): Promise<number> => {
			computed += 1;
			await Bun.sleep(1);
			return computed;
		};
		const one = new RequestBudget(10);
		const two = new RequestBudget(10);
		const run = (budget: RequestBudget) =>
			runWithRequestBudget(budget, async () => {
				chargeRequestBudget(6, 'leg');
				await Bun.sleep(2);
				const first = await memoizedInRequest('k', compute);
				const again = await memoizedInRequest('k', compute);
				expect(again).toBe(first);
				return currentRequestBudget();
			});
		const [seenOne, seenTwo] = await Promise.all([run(one), run(two)]);
		expect(seenOne).toBe(one);
		expect(seenTwo).toBe(two);
		expect(one.spent).toBe(6);
		expect(two.spent).toBe(6);
		// one computation per request, never one shared across them
		expect(computed).toBe(2);
	});
});
