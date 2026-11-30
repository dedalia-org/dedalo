/**
 * W7 review #18 — the API's version is ONE number. It is reported in three places a client
 * reads (the discovery index, /health and the MCP handshake: src/constants.ts API_VERSION),
 * shipped in package.json, and published as the OpenAPI document's info.version (and its
 * examples of the discovery and health answers). A wire change bumped none of them once
 * (2.1.0 kept after meta.response_time_ms was removed and 413/405 added); this gate keeps
 * them one value, so a bump in one place is a bump everywhere or red.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { API_VERSION } from '../src/constants';

const ROOT = join(import.meta.dir, '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

describe('the API version is one value', () => {
	test('API_VERSION is a semantic version', () => {
		expect(API_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
	});

	test('package.json ships the same version', () => {
		expect((JSON.parse(read('package.json')) as { version: string }).version).toBe(API_VERSION);
	});

	test('every version the OpenAPI document states is the same version', () => {
		const stated = [
			...read('src/docs/openapi.yaml').matchAll(/^\s+version:\s*['"]?([0-9][^'"\s]*)/gm),
		].map((match) => match[1]);
		// info.version plus the discovery and /health examples.
		expect(stated.length).toBeGreaterThanOrEqual(3);
		expect([...new Set(stated)]).toEqual([API_VERSION]);
	});
});
