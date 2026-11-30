/**
 * public_urls.ts — THE ONE LIST of a publication host's public API addresses (clarity plan P4):
 * what init's last screen fetches and what the work system's panel opens. Held here to what the
 * v2 documentation pages REALLY load (publication/server_api/v2/src/routes/docs.ts and the
 * router's route table), so a file the page gains is a file init fetches.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_API_PATHS } from '../src/provision/layout';
import {
	DOCS_PAGE_ID,
	publicApiUrls,
	publicUrlOf,
	siteOrigin,
	V1_PUBLIC_ENTRIES,
	V2_PUBLIC_ENTRIES,
} from '../src/provision/public_urls';

const REPO = join(import.meta.dir, '..', '..', '..');
const DOCS = readFileSync(join(REPO, 'publication/server_api/v2/src/routes/docs.ts'), 'utf8');
const ROUTER = readFileSync(join(REPO, 'publication/server_api/v2/src/router.ts'), 'utf8');

describe('the list', () => {
	const urls = publicApiUrls('https://example.org', { v2: '/api/v2', v1: '/api/v1' });

	test('every entry: its address is origin + path, v2 first, v1 last; ids are unique', () => {
		expect(urls.map((entry) => entry.url)).toEqual([
			'https://example.org/api/v2/health',
			'https://example.org/api/v2/docs',
			'https://example.org/api/v2/openapi.yaml',
			'https://example.org/api/v2/docs/swagger',
			'https://example.org/api/v2/docs/swagger/swagger-ui.css',
			'https://example.org/api/v2/docs/swagger/swagger-ui-bundle.js',
			'https://example.org/api/v2/docs/swagger/swagger-ui-standalone-preset.js',
			'https://example.org/api/v2/docs/scalar',
			'https://example.org/api/v2/docs/scalar/style.css',
			'https://example.org/api/v2/docs/scalar/standalone.js',
			'https://example.org/api/v1/docu/ui/',
			'https://example.org/api/v1/json/tables_info',
		]);
		for (const entry of urls) expect(entry.url).toBe(`https://example.org${entry.path}`);
		expect(new Set(urls.map((entry) => entry.id)).size).toBe(urls.length);
		expect(urls.every((entry) => entry.what.length > 0)).toBe(true);
	});

	test('a host that serves no v1 lists none of it', () => {
		const v2Only = publicApiUrls('https://example.org', { v2: DEFAULT_API_PATHS.v2, v1: null });
		expect(v2Only.every((entry) => entry.api === 'v2')).toBe(true);
		expect(publicUrlOf(v2Only, DOCS_PAGE_ID.v1)).toBeNull();
		expect(publicUrlOf(v2Only, DOCS_PAGE_ID.v2)).toBe(
			`https://example.org${DEFAULT_API_PATHS.v2}/docs`,
		);
	});

	test('a file a page loads names that page, and the page is in the list', () => {
		const ids = new Set(urls.map((entry) => entry.id));
		const loaded = urls.filter((entry) => entry.loadedBy !== undefined);
		expect(loaded.length).toBe(5);
		for (const entry of loaded) expect(ids.has(entry.loadedBy as string), entry.id).toBe(true);
	});

	test('siteOrigin: the https address of the domain', () => {
		expect(siteOrigin('museum.org')).toBe('https://museum.org');
	});
});

describe('held to the v2 API itself', () => {
	/** What the two reader pages load: `${basePath}/…` in a href, a src or a spec url. */
	const loadedByPages = [
		...DOCS.matchAll(/(?:href|src)="\$\{basePath\}(\/[^"]+)"|url: '\$\{basePath\}(\/[^']+)'/g),
	].map((match) => match[1] ?? (match[2] as string));

	test('every address the documentation pages load or link is in the list (a new one must be fetched too)', () => {
		expect(loadedByPages.length).toBeGreaterThanOrEqual(8);
		const tails = new Set(V2_PUBLIC_ENTRIES.map((entry) => entry.tail));
		for (const tail of loadedByPages) expect(tails.has(tail), tail).toBe(true);
	});

	test('every file entry is one a page really loads; every page entry is a registered route', () => {
		for (const entry of V2_PUBLIC_ENTRIES.filter((row) => row.loadedBy !== undefined))
			expect(loadedByPages, entry.id).toContain(entry.tail);
		for (const entry of V2_PUBLIC_ENTRIES.filter((row) => row.loadedBy === undefined)) {
			expect(ROUTER, entry.id).toContain(`register('GET', '${entry.tail}',`);
		}
	});

	test("v1's page is the directory its release ships; its data call is the guide's, through the JSON door", () => {
		expect(V1_PUBLIC_ENTRIES.map((entry) => entry.tail)).toEqual([
			'/docu/ui/',
			'/json/tables_info',
		]);
		expect(() =>
			readFileSync(join(REPO, 'publication/server_api/v1/docu/ui/index.html')),
		).not.toThrow();
		// The call the v1 guide documents (docs/diffusion/publication_api/publication_api.md), its
		// access code left out: the address carries no secret.
		const call = V1_PUBLIC_ENTRIES.find((entry) => entry.id === 'v1.json');
		expect(call?.kind).toBe('json');
		expect(call?.tail).not.toContain('code=');
		const guide = readFileSync(
			join(REPO, 'docs/diffusion/publication_api/publication_api.md'),
			'utf8',
		);
		expect(guide).toContain(`/server_api/v1${call?.tail}?code=`);
		// The JSON door the include routes it into (render/web_include.ts V1_JSON_ROUTE) is the release's.
		expect(() =>
			readFileSync(join(REPO, 'publication/server_api/v1/json/index.php')),
		).not.toThrow();
	});
});
