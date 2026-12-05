/**
 * API JSON BODY CAP — an oversize body is refused BEFORE it is buffered whole or
 * parsed, by caller class (RCX-001, owner ruling D2; WC-2026-12-05-api-json-body-cap).
 *
 * Driven through the REAL door, `handleRequest` (src/server.ts), never the
 * helper alone: the defect was the door calling `request.json()` before any
 * size or auth check, so only the door can prove it no longer does.
 *
 * THE MEASURE IS THE STREAM, NOT A SPELLING. Each oversize body is a PULL
 * stream that counts the bytes the server actually asked for. "Refused before
 * parse" therefore means: the server pulled at most cap + one chunk and
 * answered `request.body_too_large` — a door that buffers first (the old
 * `request.json()`) pulls all 256 MiB and fails the count, whatever it answers.
 * The heap delta is measured too, as the user-visible consequence.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import {
	createSession,
	destroySession,
	SESSION_COOKIE,
} from '../../src/core/security/session_store.ts';

const CTX = { requestId: 'json-body-cap', startedAt: 0 };
const HUGE = 256 * 1024 * 1024;
const CHUNK = 64 * 1024;

/** A body of `[{},{},…` produced on demand, counting every byte the reader pulled. */
function countingBody(totalBytes: number): { stream: ReadableStream<Uint8Array>; pulled: () => number } {
	const unit = new TextEncoder().encode('{},'.repeat(CHUNK / 3));
	let sent = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (sent === 0) {
				controller.enqueue(new TextEncoder().encode('{"dd_api":"dd_utils_api","action":"login","options":['));
				sent += 1;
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

function post(body: BodyInit, headers: Record<string, string> = {}): Request {
	return new Request('http://localhost/api/v1/json', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body,
		// @ts-expect-error — duplex is required by the fetch spec for a stream body
		duplex: 'half',
	});
}

async function errorCode(response: Response): Promise<string | undefined> {
	const body = (await response.json()) as { error?: { code?: string } };
	return body.error?.code;
}

const tokens: string[] = [];
afterAll(() => {
	for (const token of tokens) destroySession(token);
});

describe('API JSON body cap (D2)', () => {
	test('the caps are the catalog defaults: anonymous 64 KiB, authenticated 8 MiB', () => {
		expect(config.ops.apiJsonBodyAnonBytes).toBe(64 * 1024);
		expect(config.ops.apiJsonBodyAuthBytes).toBe(8 * 1024 * 1024);
	});

	test('anonymous: a declared Content-Length over the cap is refused without reading a byte', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const body = countingBody(HUGE);
		const response = await handleRequest(post(body.stream, { 'Content-Length': String(HUGE) }), CTX);
		expect(await errorCode(response)).toBe('request.body_too_large');
		expect(response.status).toBe(400);
		expect(body.pulled()).toBeLessThanOrEqual(CHUNK);
	});

	test('anonymous: a 256 MiB stream with NO length is abandoned at the cap — bytes pulled and heap bounded', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		Bun.gc(true);
		const heapBefore = process.memoryUsage().heapUsed;
		const body = countingBody(HUGE);
		const response = await handleRequest(post(body.stream), CTX);
		expect(await errorCode(response)).toBe('request.body_too_large');
		// cap + one chunk in flight, never the 256 MiB a buffer-first door reads.
		expect(body.pulled()).toBeLessThanOrEqual(config.ops.apiJsonBodyAnonBytes + 2 * CHUNK);
		Bun.gc(true);
		expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(32 * 1024 * 1024);
	});

	test('anonymous: a body under the cap still reaches the parse (refusal is the cap, not the route)', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const response = await handleRequest(post('{not json'), CTX);
		expect(await errorCode(response)).toBe('request.malformed_body');
	});

	test('authenticated: 1 MiB passes the cap that refuses it anonymously; 9 MiB is refused', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const token = createSession(-1, 'root', true);
		tokens.push(token);
		const cookie = `${SESSION_COOKIE}=${token}`;
		const oneMiB = JSON.stringify({ dd_api: 'dd_core_api', action: 'get_environment', pad: 'a'.repeat(1024 * 1024) });

		const anon = await handleRequest(post(oneMiB), CTX);
		expect(await errorCode(anon)).toBe('request.body_too_large');

		const authed = await handleRequest(post(oneMiB, { cookie }), CTX);
		expect(await errorCode(authed)).not.toBe('request.body_too_large');

		const body = countingBody(HUGE);
		const over = await handleRequest(post(body.stream, { cookie }), CTX);
		expect(await errorCode(over)).toBe('request.body_too_large');
		expect(body.pulled()).toBeLessThanOrEqual(config.ops.apiJsonBodyAuthBytes + 2 * CHUNK);
	});
});
