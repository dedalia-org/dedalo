/**
 * A STREAM OUTLIVES ITS GATES: the caller's right to it is asked again (RDA-692).
 *
 * SEC7-070 closed this on the two job wires; a tool's stream (the site builder's agent transcript,
 * an NDJSON export) kept flowing after a logout, a revoked session or the start of maintenance.
 * Driven through the REAL door, dd_tools_api.tool_request, with the tool's answer stubbed; then a
 * census: every file of an api layer that opens a stream re-asks, or says here why it does not.
 */

import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test';
import { join } from 'node:path';
import { Glob } from 'bun';
import type { ApiRequestContext } from '../../src/core/api/handler_context.ts';
import { toolsApiActions } from '../../src/core/api/handlers/dd_tools_api.ts';
import type { StreamRefusal } from '../../src/core/api/job_stream.ts';
import { sessionBoundStream } from '../../src/core/api/session_bound_stream.ts';
import { createSession, destroySession } from '../../src/core/security/session_store.ts';
// snapshot BEFORE any mock.module (dd_tools_api_stream_headers.test.ts says why)
import * as realDispatchModule from '../../src/core/tools/dispatch.ts';

const REAL_DISPATCH_MODULE = { ...realDispatchModule };
const USER = 4243;
const tokens: string[] = [];

afterEach(() => {
	for (const token of tokens.splice(0)) destroySession(token);
});
afterAll(() => {
	mock.module('../../src/core/tools/dispatch.ts', () => REAL_DISPATCH_MODULE);
	mock.restore();
});

const SSE = 'text/event-stream; charset=utf-8';

/** A source fed by hand, and whether it was cancelled. */
function source() {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const state = { cancelled: false };
	const stream = new ReadableStream<Uint8Array>({
		start(own) {
			controller = own;
		},
		cancel() {
			state.cancelled = true;
		},
	});
	const say = (text: string) => controller.enqueue(new TextEncoder().encode(text));
	return { stream, state, say, close: () => controller.close() };
}

/** The door's answer for a tool that returns `stream`. */
async function served(
	stream: ReadableStream<Uint8Array>,
	contentType?: string,
	clientSignal?: AbortSignal,
) {
	mock.module('../../src/core/tools/dispatch.ts', () => ({
		...REAL_DISPATCH_MODULE,
		dispatchToolRequest: async () => ({ stream, streamContentType: contentType }),
	}));
	const sessionToken = createSession(USER, 'zztoolstream', false);
	tokens.push(sessionToken);
	const context: Partial<ApiRequestContext> = {
		principal: { userId: USER, isGlobalAdmin: false, isDeveloper: true },
		session: { userId: USER } as ApiRequestContext['session'],
		sessionToken,
		...(clientSignal ? { clientSignal } : {}),
	};
	const rqo = { source: { model: 'zz_tool', action: 'follow' }, options: {} };
	const outcome = await toolsApiActions.tool_request?.(rqo as never, context as ApiRequestContext);
	const reader = (outcome?.stream as ReadableStream<Uint8Array>).getReader();
	const next = async () => {
		const { value, done } = await reader.read();
		return done ? null : new TextDecoder().decode(value);
	};
	return { next, logout: () => destroySession(sessionToken) };
}

describe('the tool stream door asks the session again', () => {
	test('an event stream: nothing after the logout, the typed refusal, and the upstream is stopped', async () => {
		const upstream = source();
		const { next, logout } = await served(upstream.stream, SSE);
		upstream.say('data: before\n\n');
		expect(await next()).toBe('data: before\n\n');
		logout();
		upstream.say('data: zz_after_the_logout\n\n');
		const last = await next();
		expect(last).toStartWith('event: error\ndata: ');
		expect(JSON.parse(String(last).split('data: ')[1] ?? '')).toMatchObject({
			code: 'auth.not_logged',
		});
		expect(await next()).toBeNull();
		expect(upstream.state.cancelled).toBe(true);
	});

	test('an NDJSON body is cut: it never closes as a whole answer', async () => {
		const upstream = source();
		const { next, logout } = await served(upstream.stream);
		upstream.say('{"row":1}\n');
		expect(await next()).toBe('{"row":1}\n');
		logout();
		upstream.say('{"row":2}\n');
		await expect(next()).rejects.toMatchObject({ code: 'auth.not_logged' });
		expect(upstream.state.cancelled).toBe(true);
	});

	test('a client that went away stops the upstream', async () => {
		const upstream = source();
		const gone = new AbortController();
		const { next } = await served(upstream.stream, SSE, gone.signal);
		gone.abort();
		expect(await next()).toBeNull();
		expect(upstream.state.cancelled).toBe(true);
	});

	test('CONTROL: a live session reads the whole stream, and its end', async () => {
		const upstream = source();
		const { next } = await served(upstream.stream, SSE);
		upstream.say('data: a\n\n');
		upstream.close();
		expect([await next(), await next()]).toEqual(['data: a\n\n', null]);
		expect(upstream.state.cancelled).toBe(false);
	});
});

describe('sessionBoundStream', () => {
	const refusals: readonly [string, () => StreamRefusal | null, string][] = [
		['maintenance', () => 'auth.maintenance', 'auth.maintenance'],
		[
			'a check that throws',
			() => {
				throw new Error('session store gone');
			},
			'auth.not_logged',
		],
	];
	for (const [name, sessionRefusal, code] of refusals) {
		test(`a SILENT stream ends by itself: ${name}`, async () => {
			const upstream = source();
			const bound = sessionBoundStream(upstream.stream, {
				sessionRefusal,
				eventStream: true,
				checkMs: 5,
			});
			expect(await new Response(bound).text()).toContain(`"code":"${code}"`);
			expect(upstream.state.cancelled).toBe(true);
		});
	}
});

/** Streams that do NOT ask again, each with why. Shrink-only. */
const NOT_ASKED: Readonly<Record<string, string>> = {
	'src/core/api/handlers/dd_mcp_api.ts':
		'agent_chat_stream: one answer to the question this request asked, bounded by the run limits',
	'src/diffusion/api/actions.ts':
		'follow streams: queue progress only (no record data), handed over at FOLLOW_STREAM_MAX_MS',
};

test('CENSUS: every api file that opens a stream asks the session again, or is named above', async () => {
	const root = join(import.meta.dir, '../..');
	const unasked: string[] = [];
	const asked: string[] = [];
	for (const pattern of ['src/core/api/**/*.ts', 'src/diffusion/api/**/*.ts']) {
		for await (const file of new Glob(pattern).scan(root)) {
			const text = await Bun.file(join(root, file)).text();
			if (!/new ReadableStream\b/.test(text)) continue;
			(text.includes('sessionRefusal') ? asked : unasked).push(file);
		}
	}
	expect(unasked.sort()).toEqual(Object.keys(NOT_ASKED).sort());
	expect(asked).toContain('src/core/api/job_stream.ts');
	expect(asked).toContain('src/core/api/session_bound_stream.ts');
});
