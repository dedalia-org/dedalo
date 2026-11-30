/**
 * THE v1 DOCS PAGE CALLS NO THIRD PARTY (C9 campaign, measured in a browser on every host: the
 * publication API v1 `docu/ui/` page asked validator.swagger.io for a badge, handing it the
 * site's spec URL — v2 had already switched that off, v1 had not).
 *
 * Measured on the options the page REALLY passes: its inline script is run against a recording
 * stand-in for SwaggerUIBundle, then `window.onload` fires. Whether the vendored bundle READS that
 * option is checked by SPELLING (a minified bundle cannot be run here): its three read sites as
 * this version writes them — the config destructuring, the validator's default address, and the
 * nullable caster that lets null switch it off. An upgrade that rewrites any of them is red and
 * must be looked at again; it is not proof the option is honoured at run time.
 * Plus: the page names no absolute URL in its markup — a census FLOORED by the relative addresses
 * it must have read (the vendored bundle, preset and stylesheet).
 * The v2 twin: publication/server_api/v2/tests/docs-no-third-party.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const UI = join(import.meta.dir, '../../publication/server_api/v1/docu/ui');
const page = readFileSync(join(UI, 'index.html'), 'utf-8');

/** Every href/src/action value of `html`, quoted ("…", '…') or not. */
const addressesOf = (html: string): string[] =>
	[...html.matchAll(/\b(?:href|src|action)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)].map(match => (match[1] ?? match[2] ?? match[3] ?? '').trim());

/** An address that names another origin (a scheme, or protocol-relative). */
const isAbsolute = (address: string): boolean => /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(address);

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
	});

	test("the vendored bundle's read sites of validatorUrl, by spelling (see the header: a presence check of three sites, not a run)", () => {
		const bundle = readFileSync(join(UI, 'swagger-ui', 'swagger-ui-bundle.js'), 'utf-8');
		// the config read: `{validatorUrl:x}=getConfigs()`
		expect(bundle).toMatch(/\{validatorUrl:\w+\}=\w+\(\)/);
		// what it reaches when not switched off
		expect(bundle).toContain('validatorUrl:"https://validator.swagger.io/validator"');
		// null is a value the option takes
		expect(bundle).toContain('validatorUrl:{typeCaster:nullable_string}');
	});

	test('no absolute URL in the markup — and the walk read the page (its vendored addresses are seen)', () => {
		const addresses = addressesOf(page);
		expect(addresses).toEqual(expect.arrayContaining(['./swagger-ui/swagger-ui-bundle.js', './swagger-ui/swagger-ui-standalone-preset.js', './swagger-ui/swagger-ui.css']));
		expect(addresses.filter(isAbsolute)).toEqual([]);
	});

	test('the census sees an absolute address quoted or NOT (positive controls)', () => {
		const planted = '<script src=https://x.example/a.js></script><link rel=stylesheet href=//x.example/b.css><a href="https://y.example">y</a><form action=\'//z.example\'>';
		expect(addressesOf(planted).filter(isAbsolute)).toEqual(['https://x.example/a.js', '//x.example/b.css', 'https://y.example', '//z.example']);
	});
});
