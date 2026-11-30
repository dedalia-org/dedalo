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

/** The page with every INLINE script's body emptied (a `<script src=…>` tag and its attributes stay). */
const outsideInlineScripts = (html: string): string => html.replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/gi, '$1$2');

/** Every absolute address (a scheme, or protocol-relative) anywhere in `text`: any attribute, CSS url()/@import, text. */
const absoluteIn = (text: string): string[] =>
	[...text.matchAll(/(?:\b[a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>()]+/gi)].map((match) => match[0]);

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

	test('no absolute URL anywhere outside the inline script — and the walk read the page (its vendored addresses are seen)', () => {
		expect(addressesOf(page)).toEqual(expect.arrayContaining(['./swagger-ui/swagger-ui-bundle.js', './swagger-ui/swagger-ui-standalone-preset.js', './swagger-ui/swagger-ui.css']));
		const markup = outsideInlineScripts(page);
		expect(markup).toContain('./swagger-ui/swagger-ui.css'); // the scan's subject is the page, not an empty string
		expect(absoluteIn(markup)).toEqual([]);
	});

	test('the scan sees an absolute address in ANY attribute or CSS, quoted or not (positive controls)', () => {
		const planted = [
			'<script src=https://x.example/a.js></script>',
			'<link rel=stylesheet href=//x.example/b.css>',
			'<a href="https://y.example">y</a>',
			"<form action='//z.example'><button formaction=https://f.example/go>go</button></form>",
			'<img srcset="a.png 1x, https://s.example/b.png 2x">',
			'<style>@import "https://i.example/c.css"; .x { background: url(//u.example/d.png) }</style>',
			'<div style="background-image: url(\'https://v.example/e.png\')"></div>',
		].join('');
		expect(absoluteIn(outsideInlineScripts(planted))).toEqual([
			'https://x.example/a.js',
			'//x.example/b.css',
			'https://y.example',
			'//z.example',
			'https://f.example/go',
			'https://s.example/b.png',
			'https://i.example/c.css',
			'//u.example/d.png',
			'https://v.example/e.png',
		]);
		// the inline script itself is not scanned (its options are run, in the leg above)
		expect(absoluteIn(outsideInlineScripts('<script>const u = "https://w.example";</script>'))).toEqual([]);
	});
});
