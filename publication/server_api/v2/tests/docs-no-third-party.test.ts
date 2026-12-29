/**
 * THE DOCS SURFACE CALLS NO THIRD PARTY (C8, measured in a browser on three hosts: Swagger UI
 * asked validator.swagger.io for a badge with the site's spec URL in the query; Scalar loaded
 * three fonts from fonts.scalar.com).
 *
 * Two independent holds, both measured on the ANSWER, through the real router:
 *   1. the policy — every answer of the docs surface (the shell pages, and every HTML file the
 *      vendored packages ship, since the asset routes serve those too) carries a
 *      Content-Security-Policy whose every fetch directive admits this origin only. The browser
 *      then refuses a third-party request whatever a bundle's defaults are;
 *   2. the config — each page's inline script is RUN against recording stand-ins for the
 *      renderers, and the options object it really passes must switch off every default known
 *      to reach a server of the vendor's. The option names are checked against the installed
 *      bundles, so an upgrade that renames one is red instead of silently ignored.
 * Plus: no page names an absolute URL in markup.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../src/config';
import { routeRequest } from '../src/router';

const BASE = `http://127.0.0.1:3100${config.BASE_PATH}`;
const PAGES = ['/docs', '/docs/swagger', '/docs/scalar'] as const;

const get = (path: string): Promise<Response> => routeRequest(new Request(`${BASE}${path}`));

/** Directives that let the page load or reach something; each must be this origin only. */
const FETCH_DIRECTIVES = [
	'default-src',
	'script-src',
	'style-src',
	'img-src',
	'font-src',
	'connect-src',
	'worker-src',
] as const;
/** The only sources that name no other host. */
const LOCAL_SOURCES = new Set(["'self'", "'none'", "'unsafe-inline'", 'data:', 'blob:']);

/** Why this policy would let a page reach another origin; [] when it cannot. */
function policyHoles(policy: string | null): string[] {
	if (policy === null) return ['no Content-Security-Policy header'];
	const directives = new Map<string, string[]>();
	for (const part of policy.split(';')) {
		const [name, ...sources] = part.trim().split(/\s+/);
		if (name) directives.set(name.toLowerCase(), sources);
	}
	const holes: string[] = [];
	if (!directives.has('default-src')) holes.push('no default-src');
	for (const name of FETCH_DIRECTIVES) {
		for (const source of directives.get(name) ?? []) {
			if (!LOCAL_SOURCES.has(source)) holes.push(`${name} admits ${source}`);
		}
	}
	// media/frame/manifest/child and anything else fall back to default-src, judged above
	for (const [name, sources] of directives) {
		if (!name.endsWith('-src') || (FETCH_DIRECTIVES as readonly string[]).includes(name)) continue;
		for (const source of sources)
			if (!LOCAL_SOURCES.has(source)) holes.push(`${name} admits ${source}`);
	}
	return holes;
}

function packageRoot(entry: string): string {
	let dir = dirname(new URL(import.meta.resolve(entry)).pathname);
	while (!readdirSync(dir).includes('package.json')) dir = dirname(dir);
	return dir;
}

describe('the policy judge itself', () => {
	test('names a hole for a missing header, a host, a scheme, a wildcard and a missing default', () => {
		expect(policyHoles(null)).toEqual(['no Content-Security-Policy header']);
		expect(policyHoles("default-src 'self'; font-src 'self' https://fonts.scalar.com")).toEqual([
			'font-src admits https://fonts.scalar.com',
		]);
		expect(policyHoles("default-src 'self'; img-src 'self' https:")).toEqual([
			'img-src admits https:',
		]);
		expect(policyHoles("default-src 'self'; connect-src *")).toEqual(['connect-src admits *']);
		expect(policyHoles("default-src 'self'; media-src cdn.example.org")).toEqual([
			'media-src admits cdn.example.org',
		]);
		expect(policyHoles("script-src 'self'")).toEqual(['no default-src']);
		expect(
			policyHoles(
				"default-src 'self'; img-src 'self' data: blob:; script-src 'self' 'unsafe-inline'",
			),
		).toEqual([]);
	});
});

describe('every answer of the docs surface is under a this-origin-only policy', () => {
	for (const page of PAGES) {
		test(`${page}`, async () => {
			const res = await get(page);
			expect(res.status).toBe(200);
			expect(res.headers.get('Content-Type')).toContain('text/html');
			expect(policyHoles(res.headers.get('Content-Security-Policy'))).toEqual([]);
			expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
		});
	}

	test('every HTML file the vendored packages ship is answered under it too (census of the served directories)', async () => {
		const served: Array<[string, string]> = [
			['/docs/swagger/', packageRoot('swagger-ui-dist')],
			['/docs/scalar/', join(packageRoot('@scalar/api-reference'), 'dist', 'browser')],
		];
		let htmlAnswers = 0;
		const holes: string[] = [];
		for (const [prefix, dir] of served) {
			for (const name of readdirSync(dir)) {
				const res = await get(`${prefix}${name}`);
				if (res.status !== 200) continue;
				const isHtml = (res.headers.get('Content-Type') ?? '').includes('html');
				if (isHtml) htmlAnswers += 1;
				for (const hole of policyHoles(res.headers.get('Content-Security-Policy')))
					holes.push(`${prefix}${name}: ${hole}`);
			}
		}
		expect(holes).toEqual([]);
		// SEC7-045: strict allowlist serves zero vendored HTML files (index.html, oauth2-redirect.html are 404).
		expect(htmlAnswers).toBe(0);
	});

	test('no page names an absolute URL in its markup', async () => {
		const absolute: string[] = [];
		for (const page of PAGES) {
			const body = await (await get(page)).text();
			for (const match of body.matchAll(
				/\b(?:href|src|action)\s*=\s*["']?\s*((?:[a-z][a-z0-9+.-]*:)?\/\/[^"'\s>]*)/gi,
			))
				absolute.push(`${page}: ${match[1]}`);
			for (const match of body.matchAll(/url\(\s*["']?((?:[a-z][a-z0-9+.-]*:)?\/\/[^"')\s]*)/gi))
				absolute.push(`${page}: ${match[1]}`);
			for (const match of body.matchAll(/@import\s+["']([^"']*)/gi))
				absolute.push(`${page}: @import ${match[1]}`);
		}
		expect(absolute).toEqual([]);
	});
});

/** The inline (src-less) scripts of a page. */
function inlineScripts(page: string): string[] {
	// any case, any attribute: an inline script written another way still counts as one
	return [...page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script[^>]*>/gi)]
		.filter((match) => !/\ssrc\s*=/i.test(match[1]!))
		.map((match) => match[2]!);
}

describe("the renderers' own network defaults are switched off in the options the page really passes", () => {
	test('Swagger UI: validatorUrl is null (the default hands validator.swagger.io the spec URL)', async () => {
		const scripts = inlineScripts(await (await get('/docs/swagger')).text());
		expect(scripts.length).toBe(1);
		const calls: Array<Record<string, unknown>> = [];
		const bundle = Object.assign(
			(options: Record<string, unknown>) => {
				calls.push(options);
				return {};
			},
			{
				presets: { apis: 'apis' },
				plugins: { DownloadUrl: 'download' },
			},
		);
		const win: { onload?: () => void; ui?: unknown } = {};
		new Function('window', 'SwaggerUIBundle', 'SwaggerUIStandalonePreset', scripts[0]!)(
			win,
			bundle,
			'standalone',
		);
		win.onload?.();
		expect(calls.length).toBe(1);
		expect(Object.hasOwn(calls[0]!, 'validatorUrl')).toBe(true);
		expect(calls[0]!.validatorUrl).toBeNull();
		expect(calls[0]!.url).toBe(`${config.BASE_PATH}/openapi.yaml`);
		// the option is one this bundle reads
		expect(
			readFileSync(join(packageRoot('swagger-ui-dist'), 'swagger-ui-bundle.js'), 'utf-8'),
		).toContain('validatorUrl');
	});

	test('Scalar: hosted fonts, telemetry, agent, MCP, developer tools and the hosted-client button are off', async () => {
		const scripts = inlineScripts(await (await get('/docs/scalar')).text());
		expect(scripts.length).toBe(1);
		const calls: Array<[string, Record<string, unknown>]> = [];
		const scalar = {
			createApiReference: (selector: string, options: Record<string, unknown>) =>
				void calls.push([selector, options]),
		};
		const doc = { getElementById: () => ({ innerHTML: '' }) };
		new Function('Scalar', 'document', scripts[0]!)(scalar, doc);
		expect(calls.length).toBe(1);
		const options = calls[0]![1];
		expect(options).toEqual({
			url: `${config.BASE_PATH}/openapi.yaml`,
			withDefaultFonts: false,
			telemetry: false,
			agent: { disabled: true },
			mcp: { disabled: true },
			showDeveloperTools: 'never',
			hideClientButton: true,
		});
		const standalone = readFileSync(
			join(packageRoot('@scalar/api-reference'), 'dist', 'browser', 'standalone.js'),
			'utf-8',
		);
		for (const name of [
			'withDefaultFonts',
			'telemetry',
			'showDeveloperTools',
			'hideClientButton',
		]) {
			expect({ name, known: standalone.includes(`${name}:`) }).toEqual({ name, known: true });
		}
		// Since @scalar/api-reference 1.87 the bundle loads NO web fonts (system font stack;
		// `withDefaultFonts` is a deprecated no-op, still passed for older pins). The outcome
		// that matters is that no hosted font source is named anywhere in the bundle: if a
		// font host or a remote font file comes back, the switch must be looked at again.
		expect(standalone.match(/fonts\.(?:scalar|googleapis|gstatic)\.com/g) ?? []).toEqual([]);
		expect(standalone.match(/https?:\/\/[^`'"\s)]*\.(?:woff2?|ttf|otf)\b/g) ?? []).toEqual([]);
		expect(standalone.match(/@import\s+url\(\s*['"]?https?:/g) ?? []).toEqual([]);
	});
});
