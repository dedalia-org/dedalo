/**
 * CORS: the answer headers, the credentials guard, and the preflight.
 *
 * The credentials rule is the security-relevant one: `Access-Control-Allow-Credentials`
 * is sent ONLY for a named origin, never together with `*` (the classic CORS hole, and a
 * combination browsers reject outright).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { config } from '../src/config';
import { applyCors, handleOptions } from '../src/security/cors';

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
		expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS');
		expect(res.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type, X-API-Key');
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
		expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS');
		expect(res.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type, X-API-Key');
		expect(res.headers.get('Access-Control-Max-Age')).toBe('86400');
	});
});
