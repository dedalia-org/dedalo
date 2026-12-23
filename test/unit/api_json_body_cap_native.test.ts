/**
 * API JSON BODY CAP — an oversize body is refused BEFORE it is buffered whole or
 * parsed, by caller class (RCX-001, owner ruling D2; WC-2026-12-05-api-json-body-cap).
 *
 * Driven through the REAL door, `handleRequest` (src/server.ts), never the
 * helper alone: the defect was the door calling `request.json()` before any
 * size or auth check, so only the door can prove it no longer does.
 *
 * THE MEASURE IS THE STREAM, NOT A SPELLING. Each oversize body is a PULL
 * stream that counts the bytes it actually ENQUEUED. "Refused before parse"
 * therefore means: the server pulled at most cap + one chunk and answered
 * `request.body_too_large` — a door that buffers first (the old
 * `request.json()`) pulls all 256 MiB and fails the count, whatever it answers.
 * The heap delta is measured too, as the user-visible consequence.
 *
 * The 712d168dc7 review legs: the session the dispatcher runs as is read AFTER
 * the body (a session destroyed mid-upload is not dispatched), a DEAD session's
 * oversize body answers `auth.not_logged` (the client's relogin + retry), the read
 * has a wall-clock deadline, and a body that fits — in several chunks — reaches
 * dispatch intact. Every bound is derived from the LIVE caps, so an operator's
 * valid override in ../private/.env cannot redden the gate.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { SERVER_KEYS as SERVER } from '../../src/config/catalog/server.ts';
import { config } from '../../src/config/config.ts';
import { readJsonBodyWithin } from '../../src/core/api/json_body.ts';
import {
	createSession,
	destroySession,
	getSession,
	SESSION_COOKIE,
} from '../../src/core/security/session_store.ts';

const CTX = { requestId: 'json-body-cap', startedAt: 0 };
const HUGE = 256 * 1024 * 1024;
const CHUNK = 64 * 1024;
const ANON = config.ops.apiJsonBodyAnonBytes;
const AUTH = config.ops.apiJsonBodyAuthBytes;

/**
 * A body of `<prefix>{},{},…` produced on demand, counting every byte ENQUEUED
 * (what the reader actually pulled). `onPull(n)` runs before the n-th unit.
 */
function countingBody(
	totalBytes: number,
	prefix = '{"dd_api":"dd_utils_api","action":"login","options":[',
	onPull?: (pulls: number) => void,
): { stream: ReadableStream<Uint8Array>; pulled: () => number } {
	const unit = new TextEncoder().encode('{},'.repeat(CHUNK / 3));
	const head = new TextEncoder().encode(prefix);
	let sent = 0;
	let pulls = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			pulls += 1;
			onPull?.(pulls);
			if (sent === 0) {
				controller.enqueue(head);
				sent += head.byteLength;
				return;
			}
			if (sent >= totalBytes) {
				controller.close();
				return;
			}
			controller.enqueue(unit);
			sent += unit.byteLength;
		},
	});
	return { stream, pulled: () => sent };
}

/** A finite body split into `parts` chunks (a stream that ends), for the fits-and-parses legs. */
function chunkedBody(text: string, parts: number): ReadableStream<Uint8Array> {
	const bytes = new TextEncoder().encode(text);
	const size = Math.ceil(bytes.byteLength / parts);
	let offset = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (offset >= bytes.byteLength) return controller.close();
			controller.enqueue(bytes.slice(offset, offset + size));
			offset += size;
		},
	});
}

function post(body: BodyInit, headers: Record<string, string> = {}): Request {
	return new Request('http://localhost/api/v1/json', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body,
		// @ts-expect-error — duplex is required by the fetch spec for a stream body
		duplex: 'half',
	});
}

async function envelope(response: Response): Promise<{ ok?: boolean; error?: { code?: string } }> {
	return (await response.json()) as { ok?: boolean; error?: { code?: string } };
}

async function errorCode(response: Response): Promise<string | undefined> {
	return (await envelope(response)).error?.code;
}

const tokens: string[] = [];
function liveCookie(): { token: string; cookie: string } {
	const token = createSession(-1, 'root', true);
	tokens.push(token);
	return { token, cookie: `${SESSION_COOKIE}=${token}` };
}
afterAll(() => {
	for (const token of tokens) destroySession(token);
});

describe('API JSON body cap (D2)', () => {
	test('the SHIPPED defaults (the catalog, not this machine): anonymous 64 KiB, authenticated 8 MiB, 2 min read', () => {
		expect(SERVER.SERVER_MAX_JSON_BODY_ANON_BYTES.default).toBe(64 * 1024);
		expect(SERVER.SERVER_MAX_JSON_BODY_AUTH_BYTES.default).toBe(8 * 1024 * 1024);
		expect(SERVER.SERVER_JSON_BODY_READ_TIMEOUT_MS.default).toBe(120_000);
		expect(ANON).toBeLessThan(AUTH); // the legs below assume the classes differ (clamps keep it so)
	});

	test('anonymous: a declared Content-Length over the cap is refused without reading the body', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const body = countingBody(HUGE);
		const response = await handleRequest(
			post(body.stream, { 'Content-Length': String(HUGE) }),
			CTX,
		);
		expect(await errorCode(response)).toBe('request.body_too_large');
		expect(response.status).toBe(400);
		// Nothing past what the runtime prefetches on its own: the prefix (+ one unit at most),
		// far under the cap — a door that streamed to the cap pulls ~cap.
		expect(body.pulled()).toBeLessThan(ANON / 2);
	});

	test('anonymous: a 256 MiB stream with NO length is abandoned at the cap — bytes pulled and heap bounded', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		Bun.gc(true);
		const heapBefore = process.memoryUsage().heapUsed;
		const body = countingBody(HUGE);
		const response = await handleRequest(post(body.stream), CTX);
		expect(await errorCode(response)).toBe('request.body_too_large');
		// cap + one chunk in flight, never the 256 MiB a buffer-first door reads.
		expect(body.pulled()).toBeLessThanOrEqual(ANON + 2 * CHUNK);
		Bun.gc(true);
		// A quarter of the body: the process is shared, and other files' work moves its heap by tens
		// of MiB (45 measured in CI); holding the body would add 256.
		expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(HUGE / 4);
	});

	test('anonymous: a body under the cap still reaches the parse (refusal is the cap, not the route)', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const response = await handleRequest(post('{not json'), CTX);
		expect(await errorCode(response)).toBe('request.malformed_body');
	});

	test('authenticated: a body over the anonymous cap, in several chunks, is read whole and DISPATCHED; over its own cap it is refused', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const { cookie } = liveCookie();
		const fits = JSON.stringify({
			dd_api: 'dd_core_api',
			action: 'get_environment',
			pad: 'a'.repeat(ANON + 1),
		});

		expect(await errorCode(await handleRequest(post(fits), CTX))).toBe('request.body_too_large');

		const authed = await handleRequest(post(chunkedBody(fits, 5), { cookie }), CTX);
		expect(authed.status).toBe(200);
		expect((await envelope(authed)).ok).toBe(true);

		const body = countingBody(HUGE);
		const over = await handleRequest(post(body.stream, { cookie }), CTX);
		expect(await errorCode(over)).toBe('request.body_too_large');
		expect(body.pulled()).toBeLessThanOrEqual(AUTH + 2 * CHUNK);
	});

	test('a DEAD session cookie with a body over the anonymous cap is told to log in again (401 auth.not_logged), unread', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const { token, cookie } = liveCookie();
		destroySession(token);
		const save = JSON.stringify({
			dd_api: 'dd_core_api',
			action: 'save',
			pad: 'a'.repeat(ANON + 1),
		});
		const streamed = await handleRequest(post(chunkedBody(save, 3), { cookie }), CTX);
		expect(streamed.status).toBe(401);
		expect(await errorCode(streamed)).toBe('auth.not_logged');

		const body = countingBody(HUGE);
		const declared = await handleRequest(
			post(body.stream, { cookie, 'Content-Length': String(HUGE) }),
			CTX,
		);
		expect(await errorCode(declared)).toBe('auth.not_logged');
		expect(body.pulled()).toBeLessThan(ANON / 2);

		// …and a forged/dead cookie buys NO more than the anonymous cap of reading.
		const unbounded = countingBody(HUGE);
		const forged = await handleRequest(post(unbounded.stream, { cookie }), CTX);
		expect(await errorCode(forged)).toBe('auth.not_logged');
		expect(unbounded.pulled()).toBeLessThanOrEqual(ANON + 2 * CHUNK);

		// A cookie-less caller with the same body is still a size refusal.
		expect(await errorCode(await handleRequest(post(save), CTX))).toBe('request.body_too_large');
	});

	test('a session destroyed WHILE its body uploads is not dispatched: the session is read after the body', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const { token, cookie } = liveCookie();
		const csrf = getSession(token)?.csrfToken ?? '';
		// get_dedalo_files: login required, CSRF-exempt — with a stale session object it would run.
		const prefix = '{"dd_api":"dd_utils_api","action":"get_dedalo_files","pad":[';
		const body = countingBody(4 * CHUNK, prefix, (pulls) => {
			if (pulls === 3) destroySession(token); // mid-stream: the head and one unit are in
		});
		const tail = new TextEncoder().encode('{}]}');
		const stream = body.stream.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform: (chunk, controller) => controller.enqueue(chunk),
				flush: (controller) => controller.enqueue(tail),
			}),
		);
		const response = await handleRequest(
			post(stream, { cookie, 'X-Dedalo-Csrf-Token': csrf }),
			CTX,
		);
		expect(await errorCode(response)).toBe('auth.not_logged');
		expect(response.status).toBe(401);
	});
});

/** An SQO filter nested `levels` $and groups deep, as wire text. */
function deepFilterRqo(levels: number): string {
	const filter = `${'{"$and":['.repeat(levels)}{"q":"x","path":[{"section_tipo":"test3","component_tipo":"test52"}]}${']}'.repeat(levels)}`;
	return `{"action":"read","dd_api":"dd_core_api","source":{"section_tipo":"test3","tipo":"test3"},"sqo":{"section_tipo":["test3"],"filter":${filter}}}`;
}

// RCY-316: a ~3,000-deep filter overflowed the stack inside the recursive SQO schema
// (a 500) before MAX_SQO_DEPTH ran. The bound is the parse door's iterative structural
// walk (request_budget.ts assertRequestStructure, E2) — this is its WIRE gate.
describe('RCY-316 — nesting is bounded BEFORE any recursive schema walks it', () => {
	test('a 3,001-deep anonymous filter is a 400 request.budget_exceeded (depth), never a stack overflow 500', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const body = deepFilterRqo(3001);
		expect(body.length).toBeLessThan(ANON);
		const response = await handleRequest(post(body), CTX);
		expect(response.status).toBe(400);
		const answer = (await response.json()) as {
			error?: { code?: string; details?: { bound?: string } };
		};
		expect(answer.error?.code).toBe('request.budget_exceeded');
		expect(answer.error?.details?.bound).toBe('depth');
	});

	test('control: a shallow filter is not refused by the walk', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const response = await handleRequest(post(deepFilterRqo(10)), CTX);
		expect(await errorCode(response)).not.toBe('request.budget_exceeded');
	});
});

describe('the body door itself (core/api/json_body.ts)', () => {
	test('a multi-chunk body under the cap round-trips exactly', async () => {
		const value = {
			dd_api: 'dd_core_api',
			action: 'read',
			list: Array.from({ length: 4000 }, (_, i) => ({ i, s: `ü${i}` })),
		};
		const text = JSON.stringify(value);
		const parsed = await readJsonBodyWithin(post(chunkedBody(text, 7)), text.length * 2, 10_000);
		expect(parsed).toEqual(value);
	});

	test('the deadline stays inside setTimeout range: the catalog clamps it, the door caps what it is handed', async () => {
		const clamp = SERVER.SERVER_JSON_BODY_READ_TIMEOUT_MS.clamp as { min?: number; max?: number };
		expect(clamp.max).toBeDefined();
		expect(clamp.max as number).toBeLessThanOrEqual(2_147_483_647);
		// an over-range value handed straight to the door must not time a body out at once
		// (unguarded, setTimeout fires after 1 ms — before this body's 30 ms tail arrives)
		const slow = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"a":'));
				setTimeout(() => {
					controller.enqueue(new TextEncoder().encode('1}'));
					controller.close();
				}, 30);
			},
		});
		const parsed = await readJsonBodyWithin(post(slow), 1024, 3_000_000_000);
		expect(parsed).toEqual({ a: 1 });
	});

	test('a body that stops arriving is refused at the deadline (request.body_timeout), not held open', async () => {
		const stalled = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"a":'));
			},
			// never closes, never sends more
		});
		const started = performance.now();
		const failure = await readJsonBodyWithin(post(stalled), ANON, 150).catch(
			(error: unknown) => error,
		);
		expect((failure as { code?: string }).code).toBe('request.body_timeout');
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	test('a trickle that keeps sending still hits the WALL-CLOCK deadline (the idle timeout would not)', async () => {
		let timer: ReturnType<typeof setInterval> | undefined;
		const trickle = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('['));
				timer = setInterval(() => controller.enqueue(new TextEncoder().encode('1,')), 20);
			},
			cancel() {
				clearInterval(timer);
			},
		});
		const failure = await readJsonBodyWithin(post(trickle), ANON, 300).catch(
			(error: unknown) => error,
		);
		clearInterval(timer);
		expect((failure as { code?: string }).code).toBe('request.body_timeout');
	});
});
