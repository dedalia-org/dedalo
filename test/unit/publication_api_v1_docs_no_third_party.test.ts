/**
 * THE v1 DOCS PAGE CALLS NO THIRD PARTY (C9 campaign, measured in a browser on every host: the
 * publication API v1 `docu/ui/` page asked validator.swagger.io for a badge, handing it the
 * site's spec URL — v2 had already switched that off, v1 had not).
 *
 * Measured on the options the page REALLY passes: its inline script is run against a recording
 * stand-in for SwaggerUIBundle, then `window.onload` fires. The option name is checked against
 * the vendored bundle, so an upgrade that renames it is red instead of silently ignored.
 * Plus: the page names no absolute URL in its markup (it loads only its vendored copy).
 * The v2 twin: publication/server_api/v2/tests/docs-no-third-party.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const UI = join(import.meta.dir, '../../publication/server_api/v1/docu/ui');
const page = readFileSync(join(UI, 'index.html'), 'utf-8');

/** The inline (src-less) scripts of the page. */
const inlineScripts = (html: string): string[] =>
	[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]!);

describe('publication API v1 docs: Swagger UI reaches no server of the vendor', () => {
	test('validatorUrl is null in the options the page really passes; the bundle reads that option', () => {
		const scripts = inlineScripts(page);
		expect(scripts.length).toBe(1);
		const calls: Array<Record<string, unknown>> = [];
		const bundle = Object.assign(
			(options: Record<string, unknown>) => {
				calls.push(options);
				return {};
			},
			{ presets: { apis: 'apis' }, plugins: { DownloadUrl: 'download' } },
		);
		const win: { onload?: () => void; ui?: unknown; location: Record<string, string> } = {
			location: { origin: 'https://archive.example.org', pathname: '/api/v1/docu/ui/', search: '', host: 'archive.example.org' },
		};
		new Function('window', 'SwaggerUIBundle', 'SwaggerUIStandalonePreset', scripts[0]!)(win, bundle, 'standalone');
		win.onload?.();
		expect(calls.length).toBe(1);
		expect(Object.hasOwn(calls[0]!, 'validatorUrl')).toBe(true);
		expect(calls[0]!.validatorUrl).toBeNull();
		// the spec is this site's own (not vacuous: the stand-in really ran the page's onload)
		expect(String(calls[0]!.url).startsWith('https://archive.example.org/api/v1/docu/ui/json/json.php')).toBe(true);
		expect(readFileSync(join(UI, 'swagger-ui', 'swagger-ui-bundle.js'), 'utf-8')).toContain('validatorUrl');
	});

	test('no absolute URL in the markup', () => {
		const absolute = [...page.matchAll(/\b(?:href|src|action)\s*=\s*["']?\s*((?:[a-z][a-z0-9+.-]*:)?\/\/[^"'\s>]*)/gi)].map(match => match[1]);
		expect(absolute).toEqual([]);
	});
});
