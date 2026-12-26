/**
 * CORS: the answer headers, the credentials guard, and the preflight.
 *
 * The credentials rule is the security-relevant one: `Access-Control-Allow-Credentials`
 * is sent ONLY for a named origin, never together with `*` (the classic CORS hole, and a
 * combination browsers reject outright).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { handler } from '../src/app';
import { config } from '../src/config';
import { ALLOWED_REQUEST_HEADERS, applyCors, handleOptions } from '../src/security/cors';

const originalOrigin = config.CORS_ORIGIN;

afterEach(() => {
	config.CORS_ORIGIN = originalOrigin;
});

describe('applyCors', () => {
	test('wildcard origin: CORS headers set, credentials NEVER advertised', async () => {
		config.CORS_ORIGIN = '*';
		const res = applyCors(
			new Response('body', { status: 201, statusText: 'Created', headers: { 'X-Kept': '1' } }),
		);
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET, HEAD, POST, OPTIONS');
		expect(res.headers.get('Access-Control-Allow-Headers')).toBe(
			'Content-Type, X-API-Key, If-None-Match, Mcp-Protocol-Version',
		);
		expect(res.headers.get('Access-Control-Max-Age')).toBe('86400');
		expect(res.headers.has('Access-Control-Allow-Credentials')).toBe(false);
		// The wrapped response is the original one: status, text, headers and body preserved.
		expect(res.status).toBe(201);
		expect(res.statusText).toBe('Created');
		expect(res.headers.get('X-Kept')).toBe('1');
		expect(await res.text()).toBe('body');
	});

	test('named origin: that origin, and credentials allowed', () => {
		config.CORS_ORIGIN = 'https://site.example';
		const res = applyCors(new Response(null, { status: 204 }));
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://site.example');
		expect(res.headers.get('Access-Control-Allow-Credentials')).toBe('true');
	});
});

describe('handleOptions', () => {
	test('preflight: 204, no body, the configured origin and the same method/header lists', async () => {
		config.CORS_ORIGIN = 'https://site.example';
		const res = handleOptions();
		expect(res.status).toBe(204);
		expect(await res.text()).toBe('');
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://site.example');
		expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET, HEAD, POST, OPTIONS');
		expect(res.headers.get('Access-Control-Allow-Headers')).toBe(
			'Content-Type, X-API-Key, If-None-Match, Mcp-Protocol-Version',
		);
		expect(res.headers.get('Access-Control-Max-Age')).toBe('86400');
	});
});

// RDA-511/512: one header set for the preflight and the answer.
describe('the preflight and the answer agree', () => {
	const corsOf = (res: Response) =>
		Object.fromEntries([...res.headers].filter(([name]) => name.startsWith('access-control-')));

	test.each(['*', 'https://site.example'])(
		'origin %s: the same headers, credentials only for a named one',
		(origin) => {
			config.CORS_ORIGIN = origin;
			expect(corsOf(handleOptions())).toEqual(corsOf(applyCors(new Response('x'))));
			expect(handleOptions().headers.get('Access-Control-Allow-Credentials')).toBe(
				origin === '*' ? null : 'true',
			);
		},
	);

	test('the preflight allows every header the documented MCP client sends (RDA-804)', async () => {
		const sent = new Set<string>();
		const url = new URL(`http://localhost${config.BASE_PATH}${config.MCP_PATH}`);
		const transport = new StreamableHTTPClientTransport(url, {
			fetch: async (input, init) => {
				const req = new Request(String(input), init as RequestInit);
				if (req.method === 'POST') for (const [name] of req.headers) sent.add(name);
				req.headers.set('x-forwarded-for', '198.18.56.2');
				return handler(req);
			},
		});
		const client = new Client({ name: 'browser', version: '1.0.0' });
		await client.connect(transport);
		expect((await client.listTools()).tools.length).toBeGreaterThan(0);
		await client.close();
		expect([...sent]).toContain('mcp-protocol-version'); // the walk went past initialize
		const allowed = ['accept', ...ALLOWED_REQUEST_HEADERS.map((name) => name.toLowerCase())]; // Accept is safelisted
		expect([...sent].filter((name) => !allowed.includes(name))).toEqual([]);
	});

	test('a browser script can read every header the contract is written in', async () => {
		const res = await handler(
			new Request('http://localhost/databases', { headers: { 'x-forwarded-for': '198.18.56.1' } }),
		);
		const exposed = (res.headers.get('Access-Control-Expose-Headers') ?? '').split(', ');
		expect(exposed).toEqual([
			'Link',
			'ETag',
			'X-Response-Time',
			'X-Request-Id',
			'Content-Language',
		]);
		// Whatever this API adds to an answer beyond transport and policy is one of them.
		const plain =
			/^(access-control-|content-(type|length|encoding)|cache-control|vary|x-content-type|x-frame|referrer)/;
		for (const [name] of res.headers)
			if (!plain.test(name)) expect(exposed.map((h) => h.toLowerCase())).toContain(name);
	});
});
